// submit-feedback: receives in-app feedback from a logged-in user, stores it
// in public.feedback (under the caller's JWT so RLS applies), and emails the
// platform support inbox so it reaches a human immediately.
//
// Input (POST JSON): { organization_id, message, page_url?, page_path?, user_agent? }
// Auth: requires a valid user JWT (verify_jwt). Identity (uid + email) is read
// from the JWT, never trusted from the body. organization_id is taken from the
// body but RLS (WITH CHECK is_org_member) blocks filing under a foreign org.
//
// The feedback row is the durable record; the email is the reach-a-human path.
// Email failure never fails the request — the row is already saved.

import { serve } from 'https://deno.land/std@0.177.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.0';
import { loadOrgBrand, formatFromAddress } from '../_shared/orgBrand.ts';

const RESEND_API_KEY = Deno.env.get('RESEND_API_KEY')!;
const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SUPABASE_ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY')!;
const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
// Platform support inbox — overridable via env; defaults to the founder address.
const NOTIFY_EMAIL = Deno.env.get('FEEDBACK_NOTIFY_EMAIL') ?? 'jessica@journeytosteam.com';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

function esc(s: string | null | undefined): string {
  return (s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function json(obj: unknown, status: number): Response {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);

  try {
    const authHeader = req.headers.get('Authorization') ?? '';
    const token = authHeader.replace(/^Bearer\s+/i, '');
    if (!token) return json({ error: 'Not signed in' }, 401);

    // User-context client: inserts run under the caller's RLS context.
    const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      global: { headers: { Authorization: authHeader } },
    });

    // In an edge function there is no stored session, so getUser() must be given
    // the JWT explicitly — calling it bare always returns no user (401).
    const { data: userData, error: userErr } = await supabase.auth.getUser(token);
    if (userErr || !userData?.user) return json({ error: 'Not signed in' }, 401);
    const user = userData.user;

    const body = await req.json().catch(() => ({}));
    const organization_id = String(body.organization_id ?? '').trim();
    const message = String(body.message ?? '').trim();
    const page_url = body.page_url ? String(body.page_url).slice(0, 2000) : null;
    const page_path = body.page_path ? String(body.page_path).slice(0, 1000) : null;
    const user_agent = body.user_agent ? String(body.user_agent).slice(0, 1000) : null;

    // Ennie's "Send to the enrops team" (ennie-help, onboarding chunk 3) reuses
    // this path, so a help request lands in the same table and inbox as feedback.
    // It sends only the conversation id; the chat itself is read back from
    // ennie_questions under the CALLER's JWT (own rows only, RLS), never taken
    // from the body, so what reaches the inbox is what Ennie actually said.
    const ennieConversationId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
        .test(String(body.ennie_conversation_id ?? ''))
      ? String(body.ennie_conversation_id)
      : null;

    if (!organization_id) return json({ error: 'Missing organization' }, 400);
    if (!message && !ennieConversationId) return json({ error: 'Please enter some feedback' }, 400);
    if (message.length > 5000) return json({ error: 'Feedback is too long (5000 char max)' }, 400);

    let transcript = '';
    if (ennieConversationId) {
      const { data: turns, error: turnsErr } = await supabase
        .from('ennie_questions')
        .select('question, answer, answered, sources')
        .eq('conversation_id', ennieConversationId)
        .eq('organization_id', organization_id)
        .eq('auth_user_id', user.id)
        // The LATEST 20 turns (the ones that led to the request), oldest first.
        .order('created_at', { ascending: false })
        .limit(20);
      if (turnsErr) {
        // The person still reaches Jessica; she sees the chat was lost.
        console.error('submit-feedback: Ennie chat load failed:', turnsErr.message);
        transcript = '(The Ennie chat could not be attached.)';
      } else {
        transcript = (turns ?? [])
          .slice()
          .reverse()
          .map((t: { question: string; answer: string | null; answered: boolean; sources: string[] | null }) =>
            `Q: ${t.question}\nEnnie${t.answered ? '' : ' (no answer in the guides)'}: ${t.answer ?? ''}` +
            (t.answered && t.sources?.length ? `\n   [from ${t.sources.join(', ')}]` : ''))
          .join('\n\n');
      }
    }
    const isHelpRequest = ennieConversationId !== null;
    const storedMessage = isHelpRequest
      ? `${message || '(no note)'}\n\n--- Ennie chat ---\n${transcript || '(no questions asked yet)'}`
      : message;

    // Insert under the caller's JWT — RLS enforces org membership + uid match.
    // No RETURNING/.select() here: the feedback SELECT policy is platform-admin
    // only, so an org member can't read their own new row — a RETURNING insert
    // would fail the SELECT-policy visibility check. We don't need the row back.
    const { error: insErr } = await supabase
      .from('feedback')
      .insert({
        organization_id,
        auth_user_id: user.id,
        user_email: user.email ?? null,
        message: storedMessage,
        page_url,
        page_path,
        user_agent,
      });

    if (insErr) {
      // RLS denial or a DB error surfaces here. Log the detail server-side;
      // never leak internal Postgres/RLS messages to the browser.
      console.error('submit-feedback insert failed:', insErr.message);
      return json({ error: 'Could not save your feedback. Please try again.' }, 400);
    }

    // Best-effort org name for the email (caller can read their own org).
    let orgName = organization_id;
    const { data: org } = await supabase
      .from('organizations')
      .select('name')
      .eq('id', organization_id)
      .maybeSingle();
    if (org?.name) orgName = org.name;

    // A partner login (a park, a school: partners_insert_feedback) files under
    // the provider it works with, so say so; otherwise a park's Ennie help
    // request reads as that provider asking (2026-12-02). Best effort: an
    // error keeps the provider wording.
    const { data: isMember } = await supabase.rpc('is_org_member', { org_id: organization_id });
    const fromPartner = isMember === false;
    const orgLabel = fromPartner ? 'Partner of' : 'Provider';
    const who = fromPartner ? `Partner of ${orgName}` : orgName;

    // Notify the platform inbox. Never fail the request on email error.
    let emailed = false;
    try {
      // Platform identity, not a tenant's: this email is Enrops writing to
      // itself about feedback. It used to be hardcoded to
      // hello@updates.journeytosteam.com — one tenant's sending domain
      // impersonating the platform, which also means it would stop working the
      // day that tenant left. loadOrgBrand(null) resolves the Enrops row.
      // SERVICE ROLE IN A USER-CALLABLE FUNCTION - deliberate, and narrow.
      // A tenant audit will flag this line, so here is the answer up front:
      //  - It is needed. Proven on staging with set_config('role','authenticated')
      //    as an ordinary operator: SELECT on organizations WHERE slug='enrops'
      //    returns 0 rows under RLS. Without the elevated read, loadOrgBrand
      //    silently degrades to its hardcoded fallback, which is a SECOND source
      //    of truth for the platform sender and drifts the day the row changes.
      //  - It cannot leak tenant data. loadOrgBrand(client, null) reads ONLY the
      //    platform's own org + org_branding rows; no tenant row is touched
      //    because no tenant id is passed.
      //  - No caller input reaches it. The client is built here, used for this
      //    one call, and never sees the request body.
      //  - Its entire output is a From header. The feedback INSERT still runs on
      //    the caller's own RLS-scoped client above.
      const platformBrand = await loadOrgBrand(
        createClient(SUPABASE_URL, SERVICE_ROLE_KEY, { auth: { persistSession: false, autoRefreshToken: false } }),
        null,
      );
      const where = page_path ?? page_url ?? 'unknown';
      const html = `
        <div style="font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#1a1a1a;line-height:1.5">
          <h2 style="color:#1C004F;margin:0 0 12px">${isHelpRequest ? 'Help request from Ennie chat' : 'New Enrops feedback'}</h2>
          <p style="margin:0 0 4px"><strong>From:</strong> ${esc(user.email ?? 'unknown')}</p>
          <p style="margin:0 0 4px"><strong>${orgLabel}:</strong> ${esc(orgName)}</p>
          <p style="margin:0 0 12px"><strong>Page:</strong> ${esc(where)}</p>
          <div style="background:#F2F0FF;border:1px solid #e2dfd5;border-radius:10px;padding:14px 16px;white-space:pre-wrap">${esc(storedMessage)}</div>
          <p style="color:#6b6b6b;font-size:12px;margin-top:16px">Reply to this email to respond directly to ${esc(user.email ?? 'the sender')}.</p>
        </div>`;
      const text = `${isHelpRequest ? 'Help request from Ennie chat' : 'New Enrops feedback'}\nFrom: ${user.email ?? 'unknown'}\n${orgLabel}: ${orgName}\nPage: ${where}\n\n${storedMessage}`;
      const r = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${RESEND_API_KEY}` },
        body: JSON.stringify({
          from: formatFromAddress(platformBrand),
          // UNCHANGED: replies go to the person who wrote the feedback, exactly
          // as the body promises.
          to: NOTIFY_EMAIL,
          reply_to: user.email ?? undefined,
          subject: `${isHelpRequest ? '[Enrops help request]' : '[Enrops feedback]'} ${who} — ${user.email ?? 'user'}`,
          html,
          text,
        }),
      });
      emailed = r.ok;
    } catch (_e) {
      emailed = false;
    }

    return json({ ok: true, emailed }, 200);
  } catch (e) {
    console.error('submit-feedback unexpected error:', String(e));
    return json({ error: 'Something went wrong. Please try again.' }, 500);
  }
});
