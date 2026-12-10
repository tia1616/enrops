// family-access — a parent managing who else can see their child (20261210a).
//
//   { action: 'invite', student_ids (or one student_id), first_name, last_name, email }
//       Gives the other parent their own login. Sending it again re-sends.
//   { action: 'pickup_changed', student_id }
//       Called after a pickup save; emails the child's other parent(s).
//   { action: 'absence', items: [{ registration_id, date }], absent, note }
//       A child will miss these class days (or won't after all); emails whoever
//       is teaching.
//
// verify_jwt is true, but the anon key passes that too, so the caller is always
// resolved to a signed-in parent here. The invite rules themselves live in the
// database (invite_student_parent), run AS the caller.

import { serve } from 'https://deno.land/std@0.177.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.0';
import { corsHeaders, json, adminClient } from '../_shared/instructor.ts';
import { sendOtherParentInvites, sendCareChanged } from '../_shared/otherParent.ts';
import { sendAbsences } from '../_shared/absence.ts';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SORRY = 'Something went wrong. Please try again.';

serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
  try {
    const auth = req.headers.get('Authorization') ?? '';
    const token = auth.replace(/^Bearer\s+/i, '').trim();
    const admin = adminClient();
    const { data: u, error: uErr } = await admin.auth.getUser(token);
    if (uErr || !u?.user) return json({ error: 'Please sign in again.' }, 401);

    const caller = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!, {
      global: { headers: { Authorization: `Bearer ${token}` } },
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const body = await req.json().catch(() => ({}));

    if (body.action === 'absence') {
      // The database decides which days this parent may report, and answers with
      // only the ones that really changed, so nothing is announced twice.
      const absent = body.absent === true;
      const [{ data: ids, error }, { data: me }] = await Promise.all([
        caller.rpc('set_absences', { p_items: body.items, p_absent: absent, p_note: String(body.note ?? '').slice(0, 300) }),
        caller.rpc('current_parent_id'),
      ]);
      if (error) {
        console.warn('[family-access] absence refused', error.code, error.message);
        return json({ error: error.code === 'PF001' ? error.message : SORRY }, 400);
      }
      // Saved now. An email that fails must not read as a report that failed.
      let sent = { told: 0, missed: (ids as string[]).length };
      if (sent.missed) {
        try {
          sent = await sendAbsences(admin, { ids: ids as string[], absent, byParentId: me as string });
        } catch (e) {
          console.error('[family-access] absence emails:', (e as Error).message);
        }
      }
      return json({ ok: true, unchanged: !(ids as string[]).length, ...sent });
    }

    if (body.action === 'invite') {
      const kids = [...new Set((Array.isArray(body.student_ids) ? body.student_ids : [body.student_id]).map(String))] as string[];
      if (!kids.length || kids.length > 10 || !kids.every((k) => UUID_RE.test(k))) return json({ error: SORRY }, 400);
      // Each child is checked on its own: the do-not-release list is per child, so
      // one refusal must not stop the others, nor be quietly skipped.
      const made: Array<{ id: string; student_id: string }> = [];
      const refused: Array<{ student_id: string; error: string }> = [];
      for (const student_id of kids) {
        const { data: id, error } = await caller.rpc('invite_student_parent', {
          p_student_id: student_id,
          p_first_name: String(body.first_name ?? '').slice(0, 80),
          p_last_name: String(body.last_name ?? '').slice(0, 80),
          p_email: String(body.email ?? '').slice(0, 200),
        });
        if (error) {
          // PF001 is written for a parent; anything else carries internals.
          console.warn('[family-access] invite refused', error.code, error.message);
          refused.push({ student_id, error: error.code === 'PF001' ? error.message : SORRY });
        } else made.push({ id: id as string, student_id });
      }
      if (!made.length) return json({ error: refused[0].error }, 400);
      const { data: rows } = await admin.from('student_parents').select('id, sent_at').in('id', made.map((m) => m.id));
      // Once a day per invite: it goes out in the provider's name.
      const recent = new Set((rows ?? []).filter((r) => r.sent_at && Date.now() - Date.parse(r.sent_at) < 20 * 3_600_000).map((r) => r.id));
      const due = made.filter((m) => !recent.has(m.id));
      if (!due.length) {
        return json({ error: 'We already emailed them today. They can sign in any time with that email address, or you can send it again tomorrow.' }, 400);
      }
      const r = await sendOtherParentInvites(admin, due.map((m) => m.id));
      if (r.suppressed) return json({ error: 'This test site does not email that address.' }, 400);
      if (!r.sent) return json({ error: "We couldn't send that email. Please check the address and try again." }, 502);
      return json({ ok: true, emailed: due.map((m) => m.student_id), refused });
    }

    const studentId = String(body.student_id ?? '');
    if (!UUID_RE.test(studentId)) return json({ error: SORRY }, 400);

    if (body.action === 'pickup_changed') {
      const [{ data: can }, { data: me }] = await Promise.all([
        caller.rpc('parent_can_manage_student', { p_student_id: studentId }),
        caller.rpc('current_parent_id'),
      ]);
      if (can !== true || typeof me !== 'string') return json({ error: 'not_allowed' }, 403);
      return json({ ok: true, ...(await sendCareChanged(admin, { studentId, byParentId: me })) });
    }
    return json({ error: SORRY }, 400);
  } catch (e) {
    console.error('[family-access]', (e as Error).message);
    return json({ error: SORRY }, 500);
  }
});
