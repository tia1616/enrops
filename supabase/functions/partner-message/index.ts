// partner-message - a plain message between a provider and a school partner
// (20261130a; Stacey Allington, City of Vancouver, 2026-11-30: "How do you send
// a general message to the partner from enrops?").
//
//   POST { partner_id, direction: "to_provider" | "to_partner", subject,
//          body_html, contact_ids?, copy_me? }   (signed in; verify_jwt = true)
//
// WHO MAY SEND AND WHO GETS IT IS DECIDED IN THE DATABASE, as the caller:
// create_partner_message checks the caller is a login of that partner
// (to_provider) or an admin of the provider (to_partner), resolves the
// recipients itself (the provider's owners and admins; or the partner contacts
// picked, by id), caps a person at 20 a day, and records the row. This
// function only sends that row and marks it sent or failed.
//
// From enrops's verified sender as "<name> (<where>) via enrops", reply-to the
// person who wrote it, so a reply is an ordinary email between the two of
// them. The body is rebuilt from an allow-list (messageEmail.ts).

import { serve } from "https://deno.land/std@0.177.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.0";
import { loadOrgBrand, encodeDisplayName } from "../_shared/orgBrand.ts";
import { isEmailAllowed } from "../_shared/emailGuard.ts";
import { fetchWithRateLimitRetry, SINGLE_EMAIL_RETRY } from "../_shared/resendRateLimit.ts";
import { renderMessage, fromName, type MessageRow } from "./messageEmail.ts";

const RESEND_API_KEY = Deno.env.get("RESEND_API_KEY")!;
const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const PUBLIC_SITE_URL = (Deno.env.get("PUBLIC_SITE_URL") ?? "https://enrops.com").replace(/\/+$/, "");

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status: number) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "POST only." }, 405);
  const auth = req.headers.get("Authorization") ?? "";
  if (!/^Bearer\s+\S+/i.test(auth)) return json({ error: "Sign in first." }, 401);
  const body = await req.json().catch(() => ({}));

  // As the caller, so auth.uid() is theirs and the database decides.
  const asUser = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, { global: { headers: { Authorization: auth } } });
  const { data: row, error } = await asUser.rpc("create_partner_message", {
    p_partner_id: typeof body?.partner_id === "string" ? body.partner_id : null,
    p_direction: typeof body?.direction === "string" ? body.direction : null,
    p_subject: typeof body?.subject === "string" ? body.subject : "",
    p_body_html: typeof body?.body_html === "string" ? body.body_html : "",
    p_contact_ids: Array.isArray(body?.contact_ids) ? body.contact_ids.filter((x: unknown) => typeof x === "string") : null,
    p_copy_me: body?.copy_me === true,
  });
  if (error) {
    const status = error.code === "42501" ? 403 : 400;
    return json({ error: status === 403 ? "You can't send a message here." : error.message }, status);
  }

  const m = row as MessageRow & { id: string; partner_id?: string; to_emails: string[]; copy_me: boolean; organization_id: string };
  const service = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
  const mark = async (status: "sent" | "failed") => {
    const { error } = await service.from("partner_messages")
      .update({ status, sent_at: status === "sent" ? new Date().toISOString() : null }).eq("id", m.id);
    if (error) console.error(`[partner-message] could not mark ${m.id} ${status}: ${error.message}`);
  };

  const to = m.to_emails.filter(isEmailAllowed);
  const cc = m.copy_me && isEmailAllowed(m.sender_email) && !to.includes(m.sender_email) ? [m.sender_email] : [];
  if (!to.length) {
    await mark("failed");
    console.log("[partner-message] held back by the staging allowlist");
    return json({ error: "Not sent: no one on the list can be emailed from this environment." }, 400);
  }

  // Everything after the row exists is inside the try, so any failure marks
  // it failed rather than leaving it "Sending" for ever.
  try {
    const partnerId = String(body.partner_id);
    const link = m.direction === "to_provider"
      ? `${PUBLIC_SITE_URL}/admin/partner-documents/${partnerId}`
      : `${PUBLIC_SITE_URL}/partner/${partnerId}`;
    const { subject, html, text } = renderMessage(m, link);
    const brand = await loadOrgBrand(service, null); // enrops's verified sender
    const from = `${encodeDisplayName(fromName(m))} <${brand.sender_email}>`;
    const { res } = await fetchWithRateLimitRetry(() => fetch("https://api.resend.com/emails", {
      method: "POST",
      // One message row = one email: if Resend took it but the answer was lost,
      // a retry of the same row is dropped by Resend rather than sent twice.
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${RESEND_API_KEY}`, "Idempotency-Key": `partner-message-${m.id}` },
      body: JSON.stringify({
        from, to, ...(cc.length ? { cc } : {}), reply_to: m.sender_email, subject, html, text,
        tags: [{ name: "type", value: "partner_message" }],
      }),
    }), SINGLE_EMAIL_RETRY);
    if (res.ok) {
      await mark("sent");
      // A count, not the addresses: a partner never needs the provider's admins' emails.
      return json({ ok: true, id: m.id, to_count: m.to_emails.length }, 200);
    }
    console.error(`[partner-message] send failed: ${res.status} ${(await res.text()).slice(0, 200)}`);
  } catch (e) {
    console.error("[partner-message] send threw:", e);
  }
  await mark("failed");
  return json({ error: "The email didn't go. Try again in a minute." }, 502);
});
