// Supabase calls for provider documents. The rules (validation, grouping, the
// columns to write) are in providerDocumentLogic.js; authority is the
// provider_documents RLS and the private provider-documents bucket.

import { supabase } from "./supabase";
import { storagePathFor, rowFromDraft, editPatchFromDraft } from "./providerDocumentLogic.js";

export const DOCUMENT_BUCKET = "provider-documents";
const SIGNED_URL_TTL = 60 * 10;

const LIST_COLUMNS =
  "id, organization_id, partner_id, doc_type, title, received_on, effective_on, expires_on, storage_path, original_filename, updated_at, expiry_status, uploaded_by_partner_id, signature_requested_at, signed_at, signed_by_name";

/**
 * Every document this provider has on file, with its expiry status. Each
 * carries `versions`: its earlier files, newest first (20261104a), readable by
 * whoever can read the document. If that read fails the documents still load,
 * with no history shown.
 */
export async function listProviderDocuments(orgId) {
  const [docs, versions] = await Promise.all([
    supabase.from("provider_documents_with_status").select(LIST_COLUMNS).eq("organization_id", orgId),
    supabase
      .from("provider_document_versions")
      .select("id, document_id, storage_path, original_filename, received_on, effective_on, expires_on, replaced_at")
      .eq("organization_id", orgId)
      .order("replaced_at", { ascending: false }),
  ]);
  if (docs.error) throw docs.error;
  if (versions.error) console.warn("[providerDocuments] history not loaded:", versions.error.message);
  const byDoc = new Map();
  for (const v of versions.error ? [] : versions.data ?? []) {
    if (!byDoc.has(v.document_id)) byDoc.set(v.document_id, []);
    byDoc.get(v.document_id).push(v);
  }
  // Ordered for display by the page (compareByExpiry).
  return (docs.data ?? []).map((d) => ({ ...d, versions: byDoc.get(d.id) ?? [] }));
}

/**
 * All of the provider's partners, archived ones included: a document filed for a
 * partner that was later archived must still show that partner's name. The
 * "Shown to" picker offers only the active ones.
 */
export async function listPartners(orgId) {
  const { data, error } = await supabase
    .from("partners")
    // show_family_payments (20261125u, on both databases): the adoption view's "paid totals shared" tag.
    .select("id, partner_name, inactive, show_family_payments")
    .eq("organization_id", orgId)
    .order("partner_name", { ascending: true });
  if (error) throw error;
  return data ?? [];
}

/** One of the provider's partners, archived or not; null when it isn't theirs. */
export async function getPartner(orgId, partnerId) {
  const { data, error } = await supabase
    .from("partners")
    // partner_type + district_id: the district link on a district's page (20261203b;
    // the column must exist before this ships, so the migration goes first).
    .select("id, partner_name, inactive, partner_type, district_id")
    .eq("organization_id", orgId)
    .eq("id", partnerId)
    .maybeSingle();
  if (error) throw error;
  return data ?? null;
}

/**
 * Remove one file and say whether it went. Storage's remove() never rejects: a
 * refusal, or a path it could not find, resolves with an error or an empty list.
 * Both are logged rather than swallowed, so a leftover file is at least visible
 * in the console. Only the provider's own owners/admins can read a file no row
 * points at, so a leftover is never exposed to anyone else.
 */
async function removeFile(path) {
  const { data, error } = await supabase.storage.from(DOCUMENT_BUCKET).remove([path]);
  const removed = !error && Array.isArray(data) && data.length > 0;
  if (!removed) console.error("[providerDocuments] file not removed", path, error?.message ?? "nothing matched");
  return removed;
}

async function uploadFile(orgId, file) {
  const path = storagePathFor(orgId, file, crypto.randomUUID());
  const { error } = await supabase.storage
    .from(DOCUMENT_BUCKET)
    .upload(path, file, { upsert: false, contentType: file.type || undefined });
  if (error) throw error;
  return path;
}

/**
 * Add a document. The file goes up first (the row must point at a real object);
 * if the row is then refused, the orphaned file is removed again.
 */
export async function createProviderDocument(orgId, draft, file) {
  const path = await uploadFile(orgId, file);
  const { error } = await supabase.from("provider_documents").insert({
    organization_id: orgId,
    ...rowFromDraft(draft),
    storage_path: path,
    original_filename: file.name || null,
  });
  if (error) {
    await removeFile(path);
    throw error;
  }
}

/**
 * Edit a document, optionally replacing its file. A new file is uploaded and the
 * row repointed. The old file is KEPT: the database copies it into the
 * document's history as the row is repointed (20261104a), so a host can still
 * open what it reviewed. The kind and the partner are never changed here
 * (editPatchFromDraft).
 */
export async function updateProviderDocument(row, draft, file) {
  const patch = editPatchFromDraft(draft);
  let newPath = null;
  if (file) {
    newPath = await uploadFile(row.organization_id, file);
    patch.storage_path = newPath;
    patch.original_filename = file.name || null;
  }
  const { error } = await supabase.from("provider_documents").update(patch).eq("id", row.id);
  if (error) {
    if (newPath) await removeFile(newPath);
    throw error;
  }
}

/**
 * Delete a document and its history. The row goes first (its history rows go
 * with it): once it is gone, partners and the rest of the team can no longer
 * open any of its files, so a failed file removal leaves a file readable only
 * to the provider's own owners/admins (see removeFile).
 */
export async function deleteProviderDocument(row) {
  const { data: versions } = await supabase
    .from("provider_document_versions")
    .select("storage_path")
    .eq("document_id", row.id);
  const { error } = await supabase.from("provider_documents").delete().eq("id", row.id);
  if (error) throw error;
  await removeFile(row.storage_path);
  for (const v of versions ?? []) await removeFile(v.storage_path);
}

// --- A partner's own uploads (20261202s) -----------------------------------
// The same file path and history as the provider's; the row is written by
// definer RPCs that allow only an every-site admin of the partner, and only for
// a file this login just uploaded. Always for that partner only.

/** A partner adds a document onto the provider's record. */
export async function partnerAddDocument(partnerId, orgId, draft, file) {
  const path = await uploadFile(orgId, file);
  const row = rowFromDraft(draft);
  const { error } = await supabase.rpc("partner_add_document", {
    p_partner_id: partnerId,
    p_doc_type: row.doc_type,
    p_title: row.title,
    p_expires_on: row.expires_on,
    p_storage_path: path,
    p_filename: file.name || null,
    p_needs_signature: !!draft.needs_signature,
  });
  if (error) {
    await removeFile(path);
    throw error;
  }
}

/** A partner renames, re-dates or uploads a new version of its own document. */
export async function partnerUpdateDocument(row, draft, file) {
  const patch = editPatchFromDraft(draft);
  const newPath = file ? await uploadFile(row.organization_id, file) : null;
  const { error } = await supabase.rpc("partner_update_document", {
    p_id: row.id,
    p_title: patch.title,
    p_expires_on: patch.expires_on,
    p_storage_path: newPath,
    p_filename: file ? file.name || null : null,
    p_needs_signature: !!draft.needs_signature,
  });
  if (error) {
    if (newPath) await removeFile(newPath);
    throw error;
  }
}

// What each refusal from sign-provider-document means, for the signer.
const SIGN_ERRORS = {
  changed: "A new version of this document was just uploaded. Close this, open the new one, and sign that.",
  already_signed: "This document is already signed.",
  not_requested: "This document no longer needs a signature.",
  not_found: "This document isn't available to you. Only an owner or admin can sign.",
  pdf_locked: "This PDF is locked, so a signature page can't be added to it. Ask the partner for an unlocked copy.",
  pdf_unreadable: "This file couldn't be opened as a PDF. Ask the partner to upload it again.",
  name_required: "Type your full name.",
  agree_required: "Tick the box to agree.",
};

/**
 * The provider signs a document the partner sent for signature (20261203a).
 * The server adds the signature page and makes the signed copy the current
 * file. Throws an Error whose message is a sentence for the signer.
 */
export async function signProviderDocument(row, signerName) {
  const { data, error } = await supabase.functions.invoke("sign-provider-document", {
    body: { document_id: row.id, expected_path: row.storage_path, signer_name: signerName, agree: true },
  });
  if (!error && data?.ok) return data;
  let code = data?.error;
  if (!code && error?.context?.json) {
    try { code = (await error.context.json())?.error; } catch { /* not JSON */ }
  }
  throw new Error(SIGN_ERRORS[code] ?? "Couldn't sign it just now. Please try again.");
}

/**
 * A partner removes its own document and its history. Files this login
 * uploaded are deleted; any the provider uploaded as a new version stay,
 * readable only to the provider's own admins (as deleteProviderDocument).
 */
export async function partnerRemoveDocument(row) {
  const { data, error } = await supabase.rpc("partner_remove_document", { p_id: row.id });
  if (error) throw error;
  // A version the provider uploaded is not this login's to delete; removeFile
  // logs it and it stays, readable only to the provider's own admins.
  for (const path of data ?? []) await removeFile(path);
}

/**
 * Open a document in a new tab, from a click handler. The tab is opened
 * synchronously (so the browser doesn't treat it as a popup) and cut off from
 * this page before anything loads. When a new tab is refused (iPhone Safari's
 * pop-up blocker, the in-app browser of an email or social app), the file
 * opens in this tab instead and Back returns: the person is never asked to
 * change a browser setting. `onOpened` runs once the file is on its way, and
 * is awaited (for at most 1.5 seconds: the file matters more than the log)
 * before this page is left so it isn't cut off. Resolves null on
 * success, or a sentence for the person when it couldn't open. Shared by the
 * admin screen and the partner portal.
 */
export async function openDocumentInNewTab(storagePath, { onOpened } = {}) {
  const tab = window.open("", "_blank");
  if (tab) tab.opener = null;
  try {
    const url = await signedDocumentUrl(storagePath);
    if (!url) throw new Error("no link");
    if (tab) {
      tab.location.href = url;
      onOpened?.();
    } else {
      await Promise.race([onOpened?.(), new Promise((r) => setTimeout(r, 1500))]);
      window.location.assign(url);
    }
    return null;
  } catch (err) {
    tab?.close();
    return `Couldn't open that file: ${err?.message ?? "unknown error"}`;
  }
}

/** A short-lived link to open the file. */
export async function signedDocumentUrl(storagePath) {
  const { data, error } = await supabase.storage.from(DOCUMENT_BUCKET).createSignedUrl(storagePath, SIGNED_URL_TTL);
  if (error) throw error;
  return data?.signedUrl ?? null;
}
