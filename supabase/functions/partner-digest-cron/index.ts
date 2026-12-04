// partner-digest-cron - the Monday digest to each partner's host admins (spec
// v3: "Your providers this week: {n} expiring, {m} expired". Nov 6 check 7).
//
// What each host admin sees is decided in the database: partner_digest_due()
// (20261102d) reads AS that host admin, through the same functions their
// portal page reads, and returns only items to report. A login with nothing to
// report gets no row and so no email.
//
// One email per PERSON per host (Dec 4 2026): a host contact holds one login
// per provider, so a parks admin with three providers got three emails.
//
// CLAIM, THEN SEND (_shared/claimThenSend.ts) over partner_digest_sends, still
// one row per login per Monday: each of the person's logins is claimed, only
// the claimed ones are listed, and a failed send releases every claim so a
// re-run that day tries again. Two runs racing on one person can split their
// providers across two emails; nothing is reported twice or dropped.
//
// From enrops itself (the platform brand), not from a provider: one digest
// covers every provider sharing with that partner.
//
// Modes:
//   cron: POST {}                                    - every partner.
//   test: POST { partner_id, test_to, today? }       - the first person holding a
//         login at partner_id, their WHOLE digest (every provider at that host),
//         sent ONLY to test_to, ledger untouched; `today` pretends it is that Monday.
//   (partner_id without test_to is a real send to the people holding it, each
//   with their whole digest.)
//
// Not openly callable: requires DIGEST_SECRET in x-cron-secret, fails closed
// if unset (verify_jwt alone is satisfied by the public anon key).

import { serve } from "https://deno.land/std@0.177.0/http/server.ts";
import { createClient, SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.39.0";
import { loadOrgBrand, formatFromAddress } from "../_shared/orgBrand.ts";
import { isEmailAllowed } from "../_shared/emailGuard.ts";
import { fetchWithRateLimitRetry, SINGLE_EMAIL_RETRY } from "../_shared/resendRateLimit.ts";
import { renderDigest, groupByRecipient, rowsOf, type DigestRow, type DigestRecipient } from "./digestEmail.ts";
import { deliverToPerson } from "./personDelivery.ts";

const RESEND_API_KEY = Deno.env.get("RESEND_API_KEY")!;
const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const PUBLIC_SITE_URL = (Deno.env.get("PUBLIC_SITE_URL") ?? "https://enrops.com").replace(/\/+$/, "");

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron-secret",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });
}

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });

  const secret = Deno.env.get("DIGEST_SECRET");
  if (!secret || req.headers.get("x-cron-secret") !== secret) {
    return json({ error: "unauthorized" }, 401);
  }

  const body = await req.json().catch(() => ({}));
  const testTo = typeof body?.test_to === "string" && body.test_to.includes("@") ? body.test_to.trim() : null;
  const onlyPartner = typeof body?.partner_id === "string" ? body.partner_id : null;
  const today = typeof body?.today === "string" && /^\d{4}-\d{2}-\d{2}$/.test(body.today) ? body.today : null;
  if (testTo && !onlyPartner) return json({ error: "test mode needs partner_id" }, 400);
  if (today && !testTo) return json({ error: "today is only allowed in test mode" }, 400);

  const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
  const { data, error } = await supabase.rpc("partner_digest_due", { p_today: today });
  if (error) return json({ ok: false, error: error.message }, 500);

  // One email per person per host (groupByRecipient): a host contact holds one
  // login per provider, and one email per login meant one email per provider.
  // A person is picked by partner_id, then sent whole: their digest lists every
  // provider at that host, which a filter on partner_id alone would cut to one.
  const due = (data ?? []) as DigestRow[];
  const noEmail = [...new Set(due.filter((r) => !(r.to_email || "").trim()).map((r) => r.access_id))];
  if (noEmail.length) console.error(`[partner-digest-cron] logins with no contact email, not sent: ${noEmail.join(",")}`);
  const recipients = groupByRecipient(due)
    .filter((p) => !onlyPartner || p.logins.some((l) => l.rows[0].partner_id === onlyPartner));

  const brand = await loadOrgBrand(supabase, null);
  const summary: unknown[] = [];
  if (testTo) {
    // A test sends one sample: the first such person's digest, every provider in it.
    const first = recipients[0];
    // The sender and Resend id come back so a test that never arrives can be traced.
    if (first) {
      const rows = rowsOf(first.logins);
      const id = await send(brand, rows, testTo);
      summary.push({ partner: rows[0].partner_name, providers: first.logins.length, items: rows.length, sent: id ? 1 : 0, from: formatFromAddress(brand), resend_id: id, ledger: "untouched (test)" });
    }
    return json({ ok: true, mode: "test", digests: summary }, 200);
  }

  for (const person of recipients) {
    const logins = person.logins.map((l) => l.accessId);
    try {
      summary.push({ partner: person.logins[0].rows[0].partner_name, logins: logins.length, ...(await sendForReal(supabase, brand, person)) });
    } catch (e) {
      console.error(`[partner-digest-cron] logins ${logins.join(",")} failed:`, e);
      summary.push({ logins, error: (e as Error).message });
    }
  }
  if (noEmail.length) summary.push({ logins: noEmail, error: "no contact email" });
  return json({ ok: true, mode: "cron", digests: summary }, 200);
});

// The claim order lives in personDelivery.ts (tested); this is the database.
function sendForReal(
  supabase: SupabaseClient,
  brand: Awaited<ReturnType<typeof loadOrgBrand>>,
  person: DigestRecipient,
) {
  const ledger = () => supabase.from("partner_digest_sends");
  return deliverToPerson(person, {
    claim: async (accessId, weekOf) => {
      const { data, error } = await ledger()
        .upsert({ access_id: accessId, week_of: weekOf, recipients: 0 }, { onConflict: "access_id,week_of", ignoreDuplicates: true })
        .select("id");
      if (error) throw new Error(`claim failed: ${error.message}`);
      return (data ?? [])[0]?.id ?? null;
    },
    confirm: async (id, sent) => {
      const { error } = await ledger().update({ recipients: sent }).eq("id", id);
      if (error) console.error(`[partner-digest-cron] ledger ${id} confirm failed (email was sent): ${error.message}`);
    },
    release: async (id) => {
      const { error } = await ledger().delete().eq("id", id);
      if (error) console.error(`[partner-digest-cron] ledger ${id} RELEASE FAILED, this digest will not retry: ${error.message}`);
    },
  }, async (rows) => (await send(brand, rows, person.to)) !== null);
}

/** The Resend message id, or null when the send failed. */
async function send(brand: Awaited<ReturnType<typeof loadOrgBrand>>, rows: DigestRow[], to: string): Promise<string | null> {
  // Staging recipient guard (no-op on prod).
  if (!isEmailAllowed(to)) {
    console.log("[partner-digest-cron] held back by the staging allowlist");
    return null;
  }
  const { subject, html, text } = renderDigest(brand, rows, PUBLIC_SITE_URL);
  try {
    // A 429 is retried (Resend's limit is per ACCOUNT). Without it a collision on
    // Monday released the claim and the digest waited for a later run.
    const { res: resp } = await fetchWithRateLimitRetry(() => fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${RESEND_API_KEY}` },
      body: JSON.stringify({
        from: formatFromAddress(brand), to, reply_to: brand.reply_to, subject, html, text,
        tags: [{ name: "type", value: "partner_digest" }],
      }),
    }), SINGLE_EMAIL_RETRY);
    if (resp.ok) return ((await resp.json().catch(() => ({}))) as { id?: string }).id ?? "unknown";
    console.error(`[partner-digest-cron] send failed: ${resp.status} ${(await resp.text()).slice(0, 200)}`);
  } catch (e) {
    console.error(`[partner-digest-cron] send threw:`, e);
  }
  return null;
}
