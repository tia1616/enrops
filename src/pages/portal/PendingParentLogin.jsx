// On the dashboard: "You asked for Dan to have their own login. Email it now?"
//
// A login asked for at checkout WITHOUT signing in is never sent on its own:
// whoever typed that email has not shown it is theirs, and this hands out access
// to a child. So it waits here for the parent, signed in, to say yes
// (create-registration leaves registration_id empty on those; 20261210a). An
// invite whose email failed to send waits here too.
import { useEffect, useState } from 'react';
import { supabase } from '../../lib/supabase.js';

const SORRY = 'Sorry, that didn’t work. Please try again.';

export default function PendingParentLogin({ parentId, orgId }) {
  const [rows, setRows] = useState([]);
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState(null); // { id, text }
  const [done, setDone] = useState('');

  useEffect(() => {
    let cancelled = false;
    if (!parentId || !orgId) return undefined;
    (async () => {
      const { data, error } = await supabase
        .from('student_parents')
        .select('id, student_id, invited_first_name, invited_last_name, invited_email, students(first_name, parent_id, registrations(status))')
        .eq('invited_by_parent_id', parentId)
        .eq('organization_id', orgId)
        .is('sent_at', null).is('accepted_at', null).is('removed_at', null)
        .order('created_at');
      if (error) console.warn('[pending login] could not load:', error.message);
      // Only a child really registered: an order started and never paid leaves one too.
      if (!cancelled) {
        setRows((data || []).filter((r) => r.students?.parent_id === parentId
          && (r.students.registrations || []).some((x) => x.status === 'confirmed')));
      }
    })();
    return () => { cancelled = true; };
  }, [parentId, orgId]);

  async function answer(row, yes) {
    if (busy) return;
    setBusy(row.id); setMsg(null); setDone('');
    try {
      if (yes) {
        const { data, error } = await supabase.functions.invoke('family-access', {
          body: {
            action: 'invite', student_id: row.student_id, first_name: row.invited_first_name,
            last_name: row.invited_last_name, email: row.invited_email,
          },
        });
        if (error || !data?.ok) {
          const detail = await error?.context?.json?.().catch(() => null);
          setMsg({ id: row.id, text: detail?.error || SORRY });
          return;
        }
        setDone(`We emailed ${row.invited_first_name} at ${row.invited_email}.`);
      } else {
        const { error } = await supabase.rpc('remove_student_parent', { p_id: row.id });
        if (error) { setMsg({ id: row.id, text: SORRY }); return; }
      }
      setRows((r) => r.filter((x) => x.id !== row.id));
    } catch {
      setMsg({ id: row.id, text: SORRY });
    } finally {
      setBusy('');
    }
  }

  if (!rows.length && !done) return null;
  return (
    <div className="mb-4 space-y-3">
      {done && <p role="status" className="rounded-2xl bg-j2s-purple-soft px-5 py-4 text-sm font-semibold text-j2s-purple">{done}</p>}
      {rows.map((r) => (
        <div key={r.id} className="rounded-2xl border-2 border-j2s-purple/15 bg-white p-5 shadow-card">
          <p className="font-semibold text-j2s-ink">
            Give {r.invited_first_name} a login for {r.students?.first_name || 'your child'}?
          </p>
          <p className="mt-1 break-words text-sm text-j2s-ink/70">
            {`${r.invited_first_name} ${r.invited_last_name}`.trim()}, {r.invited_email}. They could see classes, report an absence, change
            who picks up {r.students?.first_name || 'your child'}, and register them for more. They can&rsquo;t see your payments.
          </p>
          <div className="mt-3 flex flex-wrap items-center gap-4">
            <button type="button" disabled={!!busy} onClick={() => answer(r, true)}
              className="min-h-[44px] rounded-xl bg-j2s-purple px-5 py-2.5 font-semibold text-white hover:bg-j2s-purple/90 disabled:opacity-50">
              {busy === r.id ? 'One moment…' : 'Email them a login'}
            </button>
            <button type="button" disabled={!!busy} onClick={() => answer(r, false)}
              className="min-h-[44px] text-sm font-semibold text-j2s-ink/60 disabled:opacity-50">
              No, don&rsquo;t
            </button>
          </div>
          {msg?.id === r.id && <p role="alert" className="mt-3 text-sm font-semibold text-j2s-orange-dark">{msg.text}</p>}
        </div>
      ))}
    </div>
  );
}
