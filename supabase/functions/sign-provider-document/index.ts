// sign-provider-document - the provider signs a document a partner sent it
// (20261203a, partner portal step 6). One signer: an owner or admin of the
// provider.
//
// POST { document_id, expected_path, signer_name, agree: true }
//
// 1. Who: the caller's JWT; an accepted owner/admin of the document's provider
//    (assertRole 'admin'; record_document_signature checks again under lock).
// 2. What: the partner asked for a signature, the file is a PDF, it is still
//    the file the signer was shown (expected_path), and it is not signed yet.
// 3. The signed copy: the original bytes, fingerprinted (SHA-256), with a
//    signature page added (signaturePage.ts). The STATEMENT is written here,
//    never sent by the client (as submit-agreement).
// 4. Saved as a NEW file; record_document_signature then records the
//    signature, points the document at the new file (the original goes to the
//    document's history) and audits it, in one transaction. If that refuses,
//    the new file is removed again.
//
// The partner is emailed by partner-marketing-notify-cron (kind 'signed').
import { serve } from "https://deno.land/std@0.177.0/http/server.ts";
import { corsHeaders, json, adminClient, clientIp, userAgent } from "../_shared/instructor.ts";
import { getCaller, assertRole } from "../_shared/assertRole.ts";
import { appendSignaturePage, sha256Hex, signatureStatement } from "./signaturePage.ts";

const BUCKET = "provider-documents";

serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);

  try {
    const supabase = adminClient();
    const callerResult = await getCaller(req, supabase);
    if ("error" in callerResult) return callerResult.error;
    const { authUserId, email } = callerResult.caller;

    let body: { document_id?: string; expected_path?: string; signer_name?: string; agree?: boolean };
    try {
      body = await req.json();
    } catch {
      return json({ error: "invalid_json" }, 400);
    }
    const documentId = body.document_id?.trim();
    const expectedPath = body.expected_path?.trim();
    const signerName = (body.signer_name ?? "").replace(/\s+/g, " ").trim();
    if (!documentId || !expectedPath) return json({ error: "document_required" }, 400);
    if (signerName.length < 2 || signerName.length > 200) return json({ error: "name_required" }, 400);
    if (body.agree !== true) return json({ error: "agree_required" }, 400);

    const { data: doc, error: dErr } = await supabase
      .from("provider_documents")
      .select("id, organization_id, uploaded_by_partner_id, title, storage_path, original_filename, signature_requested_at")
      .eq("id", documentId)
      .maybeSingle();
    if (dErr) {
      console.error("[sign-provider-document] lookup failed:", dErr);
      return json({ error: "lookup_failed" }, 500);
    }
    if (!doc) return json({ error: "not_found" }, 404);

    // Not this provider's admin: the same answer as a document that doesn't exist.
    const role = await assertRole(supabase, authUserId, doc.organization_id, "admin");
    if ("error" in role) return json({ error: "not_found" }, 404);

    if (!doc.signature_requested_at || !doc.uploaded_by_partner_id) return json({ error: "not_requested" }, 409);
    if (doc.storage_path !== expectedPath) return json({ error: "changed" }, 409);
    if (!/\.pdf$/i.test(doc.storage_path)) return json({ error: "not_pdf" }, 409);

    const [{ data: org }, { data: partner }, { data: already }] = await Promise.all([
      supabase.from("organizations").select("name, timezone").eq("id", doc.organization_id).single(),
      supabase.from("partners").select("partner_name").eq("id", doc.uploaded_by_partner_id).single(),
      supabase.from("provider_document_signatures").select("id").eq("document_id", doc.id).eq("signed_storage_path", doc.storage_path).limit(1),
    ]);
    if ((already ?? []).length) return json({ error: "already_signed" }, 409);

    const { data: file, error: fErr } = await supabase.storage.from(BUCKET).download(doc.storage_path);
    if (fErr || !file) {
      console.error("[sign-provider-document] download failed:", fErr);
      return json({ error: "file_unavailable" }, 500);
    }
    const original = new Uint8Array(await file.arrayBuffer());
    const originalSha = await sha256Hex(original);

    const orgName = org?.name ?? "";
    const statement = signatureStatement(orgName);
    const signatureId = crypto.randomUUID();
    const signedAt = new Date();
    const ip = clientIp(req);
    const ua = userAgent(req);

    let signed: Uint8Array;
    try {
      signed = await appendSignaturePage(original, {
        title: doc.title || "Document",
        originalFilename: doc.original_filename,
        partnerName: partner?.partner_name ?? "The partner",
        requestedAt: doc.signature_requested_at ? new Date(doc.signature_requested_at) : null,
        orgName,
        signerName,
        signerEmail: email,
        statement,
        signedAt,
        timeZone: org?.timezone ?? "America/Los_Angeles",
        ip,
        userAgent: ua,
        originalSha256: originalSha,
        signatureId,
      });
    } catch (e) {
      const code = (e as Error).message;
      if (code === "pdf_locked" || code === "pdf_unreadable") return json({ error: code }, 422);
      throw e;
    }
    const signedSha = await sha256Hex(signed);

    const signedPath = `${doc.organization_id}/${crypto.randomUUID()}.pdf`;
    const { error: uErr } = await supabase.storage.from(BUCKET)
      .upload(signedPath, signed, { contentType: "application/pdf", upsert: false });
    if (uErr) {
      console.error("[sign-provider-document] upload failed:", uErr);
      return json({ error: "save_failed" }, 500);
    }

    const base = (doc.original_filename || doc.title || "document").replace(/\.pdf$/i, "");
    const { data: recorded, error: rErr } = await supabase.rpc("record_document_signature", {
      p_id: doc.id,
      p_expected_path: expectedPath,
      p_signed_path: signedPath,
      p_signed_filename: `${base} (signed).pdf`,
      p_signer: authUserId,
      p_signer_name: signerName,
      p_signer_email: email,
      p_statement: statement,
      p_ip: ip,
      p_user_agent: ua,
      p_original_sha256: originalSha,
      p_signed_sha256: signedSha,
      p_signature_id: signatureId,
    });
    if (rErr) {
      await supabase.storage.from(BUCKET).remove([signedPath]);
      const known = ["changed", "already_signed", "not_requested", "forbidden", "not_found"].find((k) => rErr.message?.includes(k));
      if (known) return json({ error: known === "forbidden" ? "not_found" : known }, known === "not_found" || known === "forbidden" ? 404 : 409);
      console.error("[sign-provider-document] record failed:", rErr);
      return json({ error: "save_failed" }, 500);
    }
    // The page's "Signature record" is this row's id.
    console.log(`[sign-provider-document] signed ${doc.id} signature ${recorded}`);
    return json({ ok: true, signature_id: recorded, signed_path: signedPath }, 200);
  } catch (e) {
    console.error("[sign-provider-document] failed:", e);
    return json({ error: "internal_error" }, 500);
  }
});
