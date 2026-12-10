// "Other parent's login" on a child's page: the child's own parent gives another
// parent their own sign-in, sends it again, or takes it away (20261210a).
//
// Only the child's own parent sees this. The rules (not your own email, not
// somebody on the do-not-release list) are the database's; its sentences are
// shown as they come.
import { useCallback, useEffect, useState } from 'react';
import { supabase } from '../../lib/supabase.js';
import { emailIsValid, EMAIL_LOOKS_WRONG } from '../../lib/validation.js';

const SORRY = 'Sorry, that didn’t work. Please try again.';

export default function OtherParentLogin({ studentId, childFirst, guardian, reloadKey = 0 }) {
  const [rows, setRows] = useState(null); // null = not loaded (or could not be)
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({ first_name: '', last_name: '', email: '' });
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [done, setDone] = useState('');
  const [removing, setRemoving] = useState(null);

  const load = useCallback(async () => {
    const { data, error: e } = await supabase
      .from('student_parents')
      .select('id, invited_first_name, invited_last_name, invited_email, sent_at, accepted_at')
      .eq('student_id', studentId)
      .is('removed_at', null)
      .order('created_at');
    if (e) console.warn('[other parent] could not load:', e.message);
    setRows(e ? null : data || []);
  }, [studentId]);
  useEffect(() => { load(); }, [load, reloadKey]);

  if (!rows) return null;
  const child = childFirst || 'your child';

  function start() {
    setError(''); setDone('');
    // Already have their details as the second guardian? Start from those.
    const taken = rows.some((r) => r.invited_email === String(guardian?.email ?? '').trim().toLowerCase());
    const g = taken ? {} : guardian || {};
    setForm({ first_name: g.first_name || '', last_name: g.last_name || '', email: g.email || '' });
    setOpen(true);
  }

  async function send(who, key) {
    if (busy) return;
    setError(''); setDone('');
    const first = who.first_name.trim();
    const last = who.last_name.trim();
    const email = who.email.trim();
    if (!first || !last) { setError('Add their first and last name.'); return; }
    if (!emailIsValid(email)) { setError(EMAIL_LOOKS_WRONG); return; }
    setBusy(key);
    try {
      const { data, error: e } = await supabase.functions.invoke('family-access', {
        body: { action: 'invite', student_id: studentId, first_name: first, last_name: last, email },
      });
      if (e) {
        const detail = await e.context?.json?.().catch(() => null);
        setError(detail?.error || SORRY);
      } else if (!data?.ok) {
        setError(SORRY);
      } else {
        setOpen(false);
        setDone(`We emailed ${first} at ${email}. They can sign in from that email.`);
      }
    } catch {
      setError(SORRY);
    } finally {
      await load();
      setBusy('');
    }
  }

  async function remove(row) {
    if (busy) return;
    setBusy(row.id); setError(''); setDone('');
    const { error: e } = await supabase.rpc('remove_student_parent', { p_id: row.id });
    if (e) setError(SORRY);
    else setDone(`${row.invited_first_name} no longer has access to ${child}.`);
    setRemoving(null);
    await load();
    setBusy('');
  }

  return (
    <section className="mt-8 rounded-2xl border-2 border-j2s-purple/10 bg-white p-6">
      <h2 className="font-titan text-xl text-j2s-ink">Other parent&rsquo;s login</h2>
      <p className="mt-1 text-sm text-j2s-ink/70">
        Give another parent their own login. They can see {child}&rsquo;s classes, change who picks {child} up,
        and register {child} for more. They can&rsquo;t see your payments or your do-not-release list.
      </p>

      {rows.map((r) => (
        <div key={r.id} className="mt-4 rounded-xl border-2 border-j2s-purple/10 p-4">
          <p className="font-semibold text-j2s-ink">{`${r.invited_first_name} ${r.invited_last_name}`.trim()}</p>
          <p className="break-words text-sm text-j2s-ink/70">{r.invited_email}</p>
          <p className="mt-1 text-sm text-j2s-ink/70">
            {r.accepted_at ? 'Has access' : r.sent_at ? 'Invited. They haven’t signed in yet.' : 'Not emailed yet.'}
          </p>
          {removing === r.id ? (
            <div className="mt-3">
              <p className="text-sm text-j2s-ink">
                Remove {r.invited_first_name}&rsquo;s access to {child}? Classes they paid for stay booked.
              </p>
              <div className="mt-2 flex flex-wrap gap-3">
                <button type="button" onClick={() => remove(r)} disabled={!!busy}
                  className="min-h-[44px] rounded-xl bg-j2s-orange-dark px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">
                  {busy === r.id ? 'Removing…' : 'Remove access'}
                </button>
                <button type="button" onClick={() => setRemoving(null)} disabled={!!busy}
                  className="min-h-[44px] px-3 text-sm font-semibold text-j2s-ink/60">Not now</button>
              </div>
            </div>
          ) : (
            <div className="mt-2 flex flex-wrap gap-x-5">
              {!r.accepted_at && (
                <button type="button" disabled={!!busy}
                  onClick={() => send({ first_name: r.invited_first_name, last_name: r.invited_last_name, email: r.invited_email }, r.id)}
                  className="min-h-[44px] text-sm font-semibold text-j2s-purple hover:underline disabled:opacity-50">
                  {busy === r.id ? 'Sending…' : r.sent_at ? 'Send it again' : 'Send it'}
                </button>
              )}
              <button type="button" onClick={() => { setError(''); setDone(''); setRemoving(r.id); }} disabled={!!busy}
                className="min-h-[44px] text-sm font-semibold text-j2s-ink/60 hover:text-j2s-orange-dark disabled:opacity-50">
                Remove
              </button>
            </div>
          )}
        </div>
      ))}

      {open ? (
        <form className="mt-4 grid gap-4 sm:grid-cols-2" onSubmit={(e) => { e.preventDefault(); send(form, 'new'); }}>
          {[['first_name', 'First name', 'text'], ['last_name', 'Last name', 'text'], ['email', 'Email', 'email']].map(([k, label, type]) => (
            <div key={k} className={k === 'email' ? 'sm:col-span-2' : ''}>
              <label className="label-field" htmlFor={`other-parent-${k}`}>{label}</label>
              {/* Not type=email: the browser's own bubble would replace our sentence. */}
              <input id={`other-parent-${k}`} className="input-field" inputMode={type === 'email' ? 'email' : undefined}
                autoComplete="off" value={form[k]} onChange={(e) => setForm((f) => ({ ...f, [k]: e.target.value }))} />
            </div>
          ))}
          <div className="flex flex-wrap items-center gap-4 sm:col-span-2">
            <button type="submit" disabled={!!busy}
              className="min-h-[44px] rounded-xl bg-j2s-purple px-5 py-2.5 font-semibold text-white hover:bg-j2s-purple/90 disabled:opacity-50">
              {busy === 'new' ? 'Sending…' : 'Email them a login'}
            </button>
            <button type="button" onClick={() => { setOpen(false); setError(''); }} className="min-h-[44px] text-sm font-semibold text-j2s-ink/60">
              Not now
            </button>
          </div>
        </form>
      ) : (
        <button type="button" onClick={start}
          className="mt-4 min-h-[44px] rounded-xl border-2 border-j2s-purple/30 px-4 py-2 font-semibold text-j2s-purple hover:bg-j2s-purple-soft/30">
          {rows.length ? 'Add someone else' : 'Give them a login'}
        </button>
      )}

      {error && <p role="alert" className="mt-3 text-sm font-semibold text-j2s-orange-dark">{error}</p>}
      {done && <p role="status" className="mt-3 text-sm font-semibold text-j2s-purple">{done}</p>}
    </section>
  );
}
