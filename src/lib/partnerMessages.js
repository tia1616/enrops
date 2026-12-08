// Messages between a provider and a school partner (20261130a). Authority is
// the database: create_partner_message (called by the partner-message edge
// function, as the signed-in person) decides who may send and to whom;
// partner_messages' row rule decides who may read. Nothing here decides access.

import { supabase } from "./supabase";

/**
 * Send one. `direction` "to_provider" (a partner login) or "to_partner" (a
 * provider admin, with `contactIds` picked from listMessageContacts).
 */
export async function sendPartnerMessage({ partnerId, direction, subject, bodyHtml, contactIds = null, copyMe = false }) {
  const { data, error } = await supabase.functions.invoke("partner-message", {
    body: { partner_id: partnerId, direction, subject, body_html: bodyHtml, contact_ids: contactIds, copy_me: copyMe },
  });
  if (error) {
    const detail = await error.context?.json?.().catch(() => null);
    throw new Error(detail?.error || error.message);
  }
  if (data?.error) throw new Error(data.error);
  return data;
}

/** Every message between this provider and this partner, newest first. */
export async function listPartnerMessages(partnerId) {
  const { data, error } = await supabase
    .from("partner_messages")
    .select("id, direction, sender_name, sender_email, to_emails, subject, body_html, status, created_at")
    .eq("partner_id", partnerId)
    .order("created_at", { ascending: false })
    .limit(50);
  if (error) throw error;
  return data ?? [];
}

/** The partner's contacts a provider can write to: those with an email, not marked No longer here. */
export async function listMessageContacts(partnerId) {
  const { data, error } = await supabase
    .from("partner_contacts")
    .select("id, contact_name, contact_email, contact_role")
    .eq("partner_id", partnerId)
    .is("inactive_at", null)
    .order("contact_name", { ascending: true });
  if (error) throw error;
  return (data ?? []).filter((c) => (c.contact_email || "").trim());
}
